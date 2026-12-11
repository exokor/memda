'use strict';

// Response credential TAINT census (layer 2) — CTM.
//
// Layer 1 (tests/response-credential-census.test.js) fails on a credential-NAMED response field.
// It cannot see a credential under a neutral name: `res.end(JSON.stringify({ data: key }))` is
// invisible to it. This pass follows the VALUE: it starts at an expression that yields a credential
// (readUserShellEnv, process.env.X_KEY, a keychain read, a provider-key lookup, …), propagates the
// taint inside one function, and fails when a tainted value reaches the payload argument of a JSON
// response writer — under ANY key name.
//
// SCOPE (only the setup / providers / auth / mobile / pairing / reach handler groups, located
// through the route prefixes lib/auth-rules/init/*.js records): the files in SCOPED_FILES below.
//
// OUT OF SCOPE — this pass does not see, exactly like layer 1:
//   - streamed `res.write` chunks;
//   - Server-Sent Events;
//   - WebSocket frames;
//   - file downloads or other non-JSON bodies;
//   - a payload produced by a call whose body is not in the same file — propagation opens ONE hop
//     into a same-file function's `return` only; a cross-file helper is opaque;
//   - an identifier value resolved beyond one level or across files;
//   - a credential assembled from pieces the source list below does not spell (concatenation of two
//     neutral fragments, a value read through an alias assigned in another file).
//
// SOURCES, SANITIZERS and SINKS are printed from the shared scanner (helpers/credential-census-scan.js)
// so the lists a reader sees here are the lists the analysis uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadManifestIndex, readLogicalSource } = require('../../../tools/logical-source.js');
const { scanTaint, repoRel, TAINT_SOURCE_DOCS, SANITIZER_DOCS, SINK_DOCS } = require('./helpers/credential-census-scan.js');

const CTM_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');

// The writer names layer 1 recognises (kept in step with tests/response-credential-census.test.js).
const WRITER_NAMES = [
  'json', '_json', 'jsonResponse', '_jsonResponse', 'sendJson', 'sendJsonResponse', '_sendJson',
  'respondJson', 'errorJson', 'sendError', 'send', '_send', 'reply', 'respond', 'fail',
  'writeJson', '_sendRemoteJson', 'refuse', '_badRequest', '_notFound', '_fail',
];

// The setup / providers / auth / mobile / pairing / reach handler sources (route prefixes from
// lib/auth-rules/init/*.js: /api/setup/*, /api/providers/*, /api/auth/*, /api/mobile/*,
// /api/machine-pairing/*, /api/reach/*).
const SCOPED_FILES = [
  'lib/api/setup.js',
  'lib/api/setup-network.js',
  'lib/api/setup-plugins.js',
  'lib/api/setup-wizard-handlers.js',
  'lib/setup-credential-detect.js',
  'lib/api/providers.js',
  'lib/api/reach.js',
  'lib/api/machine-pool.js',
  'lib/api/machine-pairing.js',
  'lib/api/machine-directory-pairing.js',
  'lib/api/access.js',
  'lib/api/microsoft-owner.js',
  'lib/mobile-auth-api.js',
];

function manifestOwnerIndex() {
  const owner = new Map();
  for (const manifest of loadManifestIndex(REPO_ROOT).values()) {
    for (const file of manifest.files) owner.set(file, manifest);
  }
  return owner;
}

function sourceEntries() {
  const owners = manifestOwnerIndex();
  const entries = new Map();
  for (const projectRel of SCOPED_FILES) {
    const repoRelative = `packages/ctm/${projectRel}`;
    const manifest = owners.get(repoRelative);
    // A split module is read as its composed logical source, never through today's part names.
    const entryRel = manifest ? manifest.entry : repoRelative;
    if (entries.has(entryRel)) continue;
    const abs = path.join(REPO_ROOT, entryRel);
    assert.ok(fs.existsSync(abs), `scoped file missing: ${entryRel}`);
    entries.set(entryRel, {
      rel: entryRel,
      projectRel: path.relative(CTM_ROOT, abs).split(path.sep).join('/'),
      source: manifest ? readLogicalSource(entryRel, { root: REPO_ROOT }) : fs.readFileSync(abs, 'utf8'),
    });
  }
  return [...entries.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

function scanScope() {
  const sources = sourceEntries();
  const findings = [];
  for (const entry of sources) {
    const result = scanTaint(entry.source, entry.projectRel, { writerNames: WRITER_NAMES });
    findings.push(...result.findings);
  }
  return { sources, findings };
}

// ---------------------------------------------------------------------------------------------
// REVIEWED_TAINT: a finding the analysis cannot express as safe, each with the gate that confines
// it (file:line + the check that refuses a caller who could not already read the value). A REAL
// credential reaching a response is never added here.
// ---------------------------------------------------------------------------------------------

const REVIEWED_TAINT = {};

const reviewKey = (finding) => `${finding.file}#${finding.fn}@${finding.sinkLine}:${finding.line}`;

// `node tests/response-credential-taint.test.js` prints the raw findings (used to triage); under a
// test runner it is inert.
function report() {
  const result = scanScope();
  console.log(`sources=${TAINT_SOURCE_DOCS.length} sanitizers=${SANITIZER_DOCS.length} sinks=${SINK_DOCS.length}`);
  console.log(`scoped_files=${result.sources.length} raw_findings=${result.findings.length}`);
  for (const finding of result.findings) {
    console.log(`TAINT ${reviewKey(finding)} :: ${finding.payloadText}`);
  }
}
if (require.main === module) report();

// ---------------------------------------------------------------------------------------------

test('the taint pass covers the setup / providers / auth groups (sanity floor)', () => {
  const result = scanScope();
  assert.ok(result.sources.length >= 13, `expected the scoped handler files to be read, got ${result.sources.length}`);
  assert.ok(TAINT_SOURCE_DOCS.length >= 7 && SANITIZER_DOCS.length >= 4 && SINK_DOCS.length >= 1);
});

test('a credential through a local variable and a same-file helper into a neutral key is flagged', () => {
  const planted = `
    const { readUserShellEnv } = require('./shell-env');
    function buildPayload(v) { return { data: v }; }
    function handler(req, res) {
      const key = readUserShellEnv('X_API_KEY');
      const body = buildPayload(key);
      res.end(JSON.stringify(body));
    }`;
  const { findings } = scanTaint(planted, 'planted.js', { writerNames: WRITER_NAMES });
  assert.equal(findings.length, 1, `expected the neutral-key leak to be flagged, got ${JSON.stringify(findings)}`);
});

test('a masked credential is not flagged', () => {
  const planted = `
    const { readUserShellEnv } = require('./shell-env');
    function maskKey(v) { return v.slice(0, 4) + '…'; }
    function handler(req, res) {
      const key = readUserShellEnv('X_API_KEY');
      res.end(JSON.stringify({ data: maskKey(key) }));
    }`;
  const { findings } = scanTaint(planted, 'planted.js', { writerNames: WRITER_NAMES });
  assert.deepEqual(findings, [], `maskKey() must stop the taint, got ${JSON.stringify(findings)}`);
});

test('the pre-fix Gemini probe shape — a minted key under `api_key` — is flagged (regression)', () => {
  // GET /api/setup/detect-gemini-cli returned the minted Google key this way in the pre-fix shape;
  // the analysis must still recognise that shape (`.keyString` -> the response).
  const planted = `
    async function apiSetupDetectGeminiCli(req, res) {
      const respond = (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      let apiKey;
      const getResp = await fetch('https://apikeys.googleapis.com/v2/x/keyString');
      const getData = await getResp.json();
      apiKey = getData.keyString;
      return respond({ found: true, api_key: apiKey, model: 'gemini-2.5-flash' });
    }`;
  const { findings } = scanTaint(planted, 'planted.js', { writerNames: WRITER_NAMES });
  assert.ok(findings.length >= 1, 'the pre-fix shape must be flagged');
  assert.ok(findings.some((finding) => /api_key/.test(finding.payloadText)),
    `the flagged payload must be the response object, got ${JSON.stringify(findings)}`);
});

test('a boolean fact about a credential is not flagged', () => {
  const planted = `
    function handler(req, res) {
      const key = process.env.ANTHROPIC_API_KEY;
      res.end(JSON.stringify({ has_key: Boolean(key), key_length: key.length, key_env: typeof key === 'string' }));
    }`;
  const { findings } = scanTaint(planted, 'planted.js', { writerNames: WRITER_NAMES });
  assert.deepEqual(findings, [], `a boolean/length fact must not read as a leak, got ${JSON.stringify(findings)}`);
});

test('no scoped HTTP response carries a tainted credential outside REVIEWED_TAINT', () => {
  const findings = scanScope().findings;
  const unreviewed = findings.filter((finding) => !(reviewKey(finding) in REVIEWED_TAINT))
    .map((finding) => `${reviewKey(finding)} = ${finding.payloadText}`);
  assert.deepEqual(unreviewed, [], `tainted credentials reaching a response payload: ${unreviewed.join(' | ')}`);
});

test('every REVIEWED_TAINT entry still matches a finding (no stale rows)', () => {
  const found = new Set(scanScope().findings.map(reviewKey));
  const stale = Object.keys(REVIEWED_TAINT).filter((key) => !found.has(key));
  assert.deepEqual(stale, [], `REVIEWED_TAINT entries with no matching finding: ${stale.join(' | ')}`);
});
