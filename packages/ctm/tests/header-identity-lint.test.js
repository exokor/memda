'use strict';

// Header-identity lint: no READ of a peer-identity
// header (`x-ctm-sync-peer` / `x-ctm-peer-id`) outside lib/auth-context.js, over lib/**.
//
// The rule is exercised through the lint module's exported API against temp fixture roots, and once
// against the REAL CTM tree. No child process is spawned -- a process launch inside a
// tests/ file classifies it as integration in tools/tier-placement-lint.js (which is part of
// `npm run lint`); the fixture roots are made with os.tmpdir(), which the classifier treats as
// unit-safe (tools/classify-test-tier.js:78-89).
// The CLI form is `node bin/header-identity-lint.js`, which passes on the same tree.
//
// Covered here:
//   * the three READ shapes (computed member, WHATWG-Headers get/has/getAll, destructuring) are flagged
//   * the WRITE shapes (object-literal key, assignment target, name constant) and comment/env-help
//     mentions are NOT flagged
//   * the outbound-claim read (a custom helper whose name is not a HEADERS_READ_METHOD) is NOT flagged
//     -- the documented blind spot, proved here so a change to it is a deliberate one
//   * the owner file lib/auth-context.js is never a site
//   * a GROWN baseline fails; a STALE baseline row fails; an exact baseline passes
//   * the real tree passes with 0 reads, and the lint needs NO committed baseline file

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/header-identity-lint.js');

const REAL_ROOT = path.resolve(__dirname, '..');
const roots = [];
let fixtureRoot = null;

/** Write `source` at `relative` under `root`, creating directories. */
function writeFile(root, relative, source) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

/** A fresh temp fixture root (os.tmpdir()-rooted, so it stays unit tier). */
function makeRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

// --- fixture sources ---------------------------------------------------------------------------

const READ_SHAPES_SOURCE = [
  "'use strict';",
  'module.exports = {',
  "  member: (req) => req?.headers?.['x-ctm-sync-peer'],",
  "  memberPlain: (req) => req.headers['x-ctm-peer-id'],",
  "  viaGet: (h) => h.get('x-ctm-sync-peer'),",
  "  viaHas: (h) => h.has('x-ctm-peer-id'),",
  "  viaGetAll: (h) => h.getAll('x-ctm-sync-peer'),",
  '  viaDestructure: (req) => {',
  "    const { 'x-ctm-sync-peer': claimed } = req.headers;",
  '    return claimed;',
  '  },',
  '};',
].join('\n');

const WRITE_SHAPES_SOURCE = [
  "'use strict';",
  "// a comment naming x-ctm-sync-peer and x-ctm-peer-id must not count",
  "const SYNC_PEER_HEADER = 'x-ctm-sync-peer';",
  'function outbound(id) {',
  "  const headers = { 'x-ctm-sync-peer': id, 'x-ctm-peer-id': id };",
  "  headers['x-ctm-sync-peer'] = id;",
  "  delete headers['x-ctm-peer-id'];",
  "  headers['x-ctm-sync-peer'] += '!';",
  "  for (headers['x-ctm-peer-id'] of []) { /* write target */ }",
  "  const help = 'a pool-bearer caller is never identified by an x-ctm-sync-peer header';",
  '  return { headers, name: SYNC_PEER_HEADER, help };',
  '}',
  'module.exports = { outbound };',
].join('\n');

// A custom helper that READS the sender's own claim to sign it. Its name is not a HEADERS_READ_METHOD,
// so the lint does NOT flag it -- the deliberate blind spot, proved here.
const OUTBOUND_CLAIM_READ_SOURCE = [
  "'use strict';",
  'function signOutbound(headers) {',
  "  const peerId = outboundHeaderValue(headers, 'x-ctm-sync-peer').trim();",
  '  return peerId;',
  '}',
  'function outboundHeaderValue(headers, name) {',
  '  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());',
  '  return (key && headers[key]) || \'\';',
  '}',
  'module.exports = { signOutbound };',
].join('\n');

// Names the lint cannot see: a header name held in a variable (the literal lives in the caller).
const NON_LITERAL_SOURCE = [
  "'use strict';",
  "const HEADER = 'x-ctm-sync-peer';",
  'function claimed(req) {',
  '  return req.headers[HEADER];',
  '}',
  'module.exports = { claimed };',
].join('\n');

// An upper-cased header name: isHeaderName() lower-cases before comparing, so this IS a site.
const UPPERCASE_SOURCE = "'use strict';\nmodule.exports = (h) => h.get('X-CTM-Sync-Peer');\n";

before(() => {
  fixtureRoot = makeRoot('ctm-header-identity-');
  writeFile(fixtureRoot, 'lib/claim-read.js', READ_SHAPES_SOURCE);
  writeFile(fixtureRoot, 'lib/good-writes.js', WRITE_SHAPES_SOURCE);
  writeFile(fixtureRoot, 'lib/outbound-claim.js', OUTBOUND_CLAIM_READ_SOURCE);
  writeFile(fixtureRoot, 'lib/non-literal.js', NON_LITERAL_SOURCE);
  writeFile(fixtureRoot, 'lib/upper.js', UPPERCASE_SOURCE);
  writeFile(fixtureRoot, 'lib/clean.js', "'use strict';\nmodule.exports = { n: 1 };\n");
  // The OWNER file, carrying the exact read shapes -- it must never be a site.
  writeFile(fixtureRoot, 'lib/auth-context.js', READ_SHAPES_SOURCE);
  // A nested non-lib directory must be ignored by scan() (READ_ROOTS is lib only).
  writeFile(fixtureRoot, 'server/uses-peer.js', READ_SHAPES_SOURCE);
});

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// --- the read/write classification -------------------------------------------------------------

test('the three READ shapes are flagged, with the name normalised to lower case', () => {
  const sites = lint.scanSource(READ_SHAPES_SOURCE, 'lib/read.js');
  const shapes = new Set(sites.map((s) => s.shape));
  assert.deepEqual([...shapes].sort(), ['destructure', 'headers-get', 'member'].sort());
  for (const site of sites) {
    assert.ok(['x-ctm-sync-peer', 'x-ctm-peer-id'].includes(site.name), `normalised name, got ${site.name}`);
    assert.equal(site.rel, 'lib/read.js');
    assert.ok(site.line >= 1, 'every site carries a line');
  }
  // headers-get covers get/has/getAll (three calls); member covers the two computed accesses.
  assert.equal(sites.filter((s) => s.shape === 'headers-get').length, 3);
  assert.equal(sites.filter((s) => s.shape === 'member').length, 2);
  assert.equal(sites.filter((s) => s.shape === 'destructure').length, 1);
});

test('the WRITE shapes and comment/env-help mentions are not flagged', () => {
  assert.deepEqual(lint.scanSource(WRITE_SHAPES_SOURCE, 'lib/writes.js'), []);
});

test('the outbound-claim read (a custom helper) is not flagged -- the documented blind spot', () => {
  assert.deepEqual(lint.scanSource(OUTBOUND_CLAIM_READ_SOURCE, 'lib/sign.js'), []);
});

test('a header name held in a variable is not visible to the lint (documented gap)', () => {
  assert.deepEqual(lint.scanSource(NON_LITERAL_SOURCE, 'lib/non-literal.js'), []);
});

test('an upper-cased header name IS a site (names are case-folded)', () => {
  const sites = lint.scanSource(UPPERCASE_SOURCE, 'lib/upper.js');
  assert.equal(sites.length, 1);
  assert.equal(sites[0].name, 'x-ctm-sync-peer');
});

test('the owner file lib/auth-context.js is never a site, whatever it reads', () => {
  assert.deepEqual(lint.scanSource(READ_SHAPES_SOURCE, lint.OWNER_REL), []);
});

// --- the directory scan ------------------------------------------------------------------------

test('scan() flags reads under lib/** only, skips the owner file, and skips non-lib roots', () => {
  const sites = lint.scan(fixtureRoot);
  const files = new Set(sites.map((s) => s.rel));
  assert.ok(files.has('lib/claim-read.js'));
  assert.ok(files.has('lib/upper.js'));
  assert.ok(!files.has(lint.OWNER_REL), 'the owner is skipped');
  assert.ok(!files.has('lib/good-writes.js'), 'write-only file contributes nothing');
  assert.ok(!files.has('lib/outbound-claim.js'), 'the outbound-claim helper contributes nothing');
  assert.ok(!files.has('lib/non-literal.js'), 'the variable-name read contributes nothing');
  assert.ok(![...files].some((f) => f.startsWith('server/')), 'only lib/** is scanned');
  for (const site of sites) assert.ok(site.line >= 1);
});

// --- baseline semantics -------------------------------------------------------------------------

test('baselineFromScan round-trips: an exact baseline admits every site', () => {
  const sites = lint.scan(fixtureRoot);
  const baseline = lint.baselineFromScan(sites);
  assert.equal(baseline.version, 1);
  assert.deepEqual(lint.violations(sites, baseline), []);
});

test('a GROWN baseline fails: a site with no baseline row is a violation naming the file', () => {
  const sites = [{ rel: 'lib/new-read.js', line: 7, name: 'x-ctm-sync-peer', shape: 'member' }];
  const failures = lint.violations(sites, { version: 1, files: {} });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /lib\/new-read\.js:7/);
  assert.match(failures[0], /x-ctm-sync-peer/);
  assert.match(failures[0], /outside lib\/auth-context\.js/);
});

test('a STALE baseline row fails: a row whose read is gone is reported as stale', () => {
  const failures = lint.violations([], { version: 1, files: { 'lib/gone.js': ['x-ctm-peer-id'] } });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /stale baseline row x-ctm-peer-id/);
});

test('a baseline row admits that file+name only, not a different name', () => {
  const sites = [{ rel: 'lib/x.js', line: 1, name: 'x-ctm-peer-id', shape: 'member' }];
  const failures = lint.violations(sites, { version: 1, files: { 'lib/x.js': ['x-ctm-sync-peer'] } });
  // The unlisted read is a violation, AND the row that admitted only the other name is now stale
  // (its read is gone) -- both are reported; the point here is the first.
  assert.ok(failures.some((f) => /lib\/x\.js:1 read of x-ctm-peer-id/.test(f)), 'the unlisted name is reported');
  assert.ok(!failures.some((f) => /read of x-ctm-sync-peer/.test(f)), 'the admitted name is not reported as a read');
});

// --- the real tree -----------------------------------------------------------------------------

test('the real CTM tree has 0 reads outside the owner, and needs NO baseline file', () => {
  assert.deepEqual(lint.scan(REAL_ROOT), [], 'no read of a peer-identity header outside lib/auth-context.js');
  // With no committed baseline the lint reads an empty one and still passes -- so `--write-baseline`
  // is not needed for the real tree to be green.
  assert.ok(!fs.existsSync(lint.BASELINE_PATH), `no baseline file is committed (${lint.BASELINE_PATH})`);
  assert.deepEqual(lint.readBaseline(), { version: 1, files: {} }, 'a missing baseline reads as empty');
  assert.deepEqual(lint.violations(lint.scan(REAL_ROOT), lint.readBaseline()), []);
});
