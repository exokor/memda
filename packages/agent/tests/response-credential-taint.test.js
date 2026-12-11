'use strict';

// Response credential TAINT census (layer 2) — Memda.
//
// Layer 1 (tests/response-credential-census.test.js) fails on a credential-NAMED response field.
// It cannot see a credential under a neutral name: `res.end(JSON.stringify({ data: key }))` is
// invisible to it. This pass follows the VALUE: it starts at an expression that yields a credential
// (readUserShellEnv, process.env.X_KEY, a keychain read, a provider-key lookup, an encrypted-key
// column, …), propagates the taint inside one function, and fails when a tainted value reaches the
// payload argument of a JSON response writer — under ANY key name.
//
// SCOPE (only the setup / providers / model-admin / gateways / auth handler groups): the files in
// SCOPED_FILES below.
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
const { scanTaint, TAINT_SOURCE_DOCS, SANITIZER_DOCS, SINK_DOCS } = require('./helpers/credential-census-scan.js');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MEMDA_ROOT, '../..');

// The writer names layer 1 recognises (kept in step with tests/response-credential-census.test.js).
const WRITER_NAMES = [
  'json', 'jsonResponse', '_jsonResponse', 'sendJson', 'sendError', '_send',
  'respondWithApiRead', 'send413', 'sendOnce', 'sendJsonError',
];

// The setup / providers / model-admin / gateways / auth handler sources.
const SCOPED_FILES = [
  'http/setup-api.js',
  'http/model-admin.js',
  'http/model-admin-shared.js',
  'http/model-admin-isolated.js',
  'http/model-admin-remote.js',
  'http/model-proxy-providers.js',
  'http/provider-api.js',
  'http/model-gateways.js',
  'http/gws-api.js',
  'http/auth.js',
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
    const repoRelative = `packages/agent/${projectRel}`;
    const manifest = owners.get(repoRelative);
    // A split module is read as its composed logical source, never through today's part names.
    const entryRel = manifest ? manifest.entry : repoRelative;
    if (entries.has(entryRel)) continue;
    const abs = path.join(REPO_ROOT, entryRel);
    assert.ok(fs.existsSync(abs), `scoped file missing: ${entryRel}`);
    entries.set(entryRel, {
      rel: entryRel,
      projectRel: path.relative(MEMDA_ROOT, abs).split(path.sep).join('/'),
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

test('the taint pass covers the setup / providers / model-admin / auth groups (sanity floor)', () => {
  const result = scanScope();
  assert.ok(result.sources.length >= 10, `expected the scoped handler files to be read, got ${result.sources.length}`);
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

test('a boolean fact about a credential is not flagged', () => {
  const planted = `
    function handler(req, res) {
      const key = process.env.OPENAI_API_KEY;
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
