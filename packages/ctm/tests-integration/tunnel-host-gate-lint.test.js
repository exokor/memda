'use strict';

// Witness: the "is this request a Dev Tunnel?"
// question was answered three times by inspecting `req.headers.host` next to a `.devtunnels.ms`
// check, and in production the Host of a tunnelled request is `localhost:<port>` — the forwarded
// headers carry the tunnel hostname. All three gates never fired. These tests prove the lint
// fails the shipped shape, passes the classified shape, and is actually wired to the tree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const script = path.join(root, 'bin', 'tunnel-host-gate-lint.js');
// Literal specifier (not `require(script)`): dynamic-require-lint requires a declared/resolvable
// path, and the CLI spawn below still needs the absolute one.
const { ALLOWLIST, lintSource, lintTree } = require('../bin/tunnel-host-gate-lint');

// The three shipped gate sites, verbatim.
const SHIPPED_SITES = Object.freeze({
  'redirect': 'function shouldRedirectDevTunnelRootToMobile(req) {\n  if (!isMicrosoftDevTunnelHost(req.headers.host)) return false;\n  return true;\n}\n',
  'httpLedger': 'function _ledgeredHttpHandler(req, res) {\n  if (isMicrosoftDevTunnelHost(req.headers.host)) _tunnelEgressLedger.trackHttp(req, res);\n  return inner(req, res);\n}\n',
  'wsLedger': 'function onConnection(ws, req) {\n  if (isMicrosoftDevTunnelHost(req.headers.host)) _tunnelEgressLedger.trackWs(ws, req);\n}\n',
});

function fixtureTree(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tunnel-gate-lint-'));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return dir;
}

function runCli(args = []) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('lintSource flags every Host-gated tunnel site shape that shipped', () => {
  for (const [name, source] of Object.entries(SHIPPED_SITES)) {
    const findings = lintSource(source);
    assert.equal(findings.length, 1, `${name}: expected exactly one site, got ${JSON.stringify(findings)}`);
    assert.equal(findings[0].line, 2, `${name}: site line`);
    assert.match(findings[0].rule, /managed-tunnel signal/);
  }
});

test('lintSource flags bracket and optional-chaining Host reads, and a numeric same-line gate', () => {
  const bracket = lintSource('const h = req.headers[\'host\'];\nif (h.endsWith(\'.trycloudflare.com\')) return true;\n');
  assert.equal(bracket.length, 1, JSON.stringify(bracket));
  const optional = lintSource('if (req?.headers?.host && isManagedHttpsTunnelHost(req?.headers?.host)) return true;\n');
  assert.equal(optional.length, 1, JSON.stringify(optional));
  const bare = lintSource('if (req.headers.host === \'example\') { /* nothing */ }\nconst t = \'x.devtunnels.ms\';\n');
  assert.equal(bare.length, 1, JSON.stringify(bare));
});

test('lintSource ignores a Host read that is far from any tunnel signal', () => {
  const source = [
    'const host = req.headers.host;',
    '',
    '',
    '',
    '',
    'function isTunnel() { return true; } // devtunnels mentioned here',
    '',
  ].join('\n');
  assert.deepEqual(lintSource(source), []);
});

test('lintSource ignores a Host read inside a string literal or a comment', () => {
  assert.deepEqual(lintSource('const doc = "req.headers.host is not a tunnel check"; // devtunnels\n'), []);
  assert.deepEqual(lintSource('// req.headers.host near devtunnels is the banned shape\nconst x = 1;\n'), []);
  assert.deepEqual(lintSource('/* isMicrosoftDevTunnelHost(req.headers.host) — banned */\nconst x = 1;\n'), []);
});

test('lintSource accepts the classified shape it is telling authors to write', () => {
  const source = [
    "const { classifyTunnelRequest } = require('./lib/transport-security');",
    'function shouldRedirectDevTunnelRootToMobile(req) {',
    "  if (classifyTunnelRequest(req).kind !== 'tunnel') return false;",
    '  return true;',
    '}',
  ].join('\n');
  assert.deepEqual(lintSource(source), []);
});

test('the classifier itself reads Host near the tunnel predicate — and is allowlisted', () => {
  const classifierPath = path.join(root, 'lib', 'transport-security.js');
  const text = fs.readFileSync(classifierPath, 'utf8');
  // Sensitivity: the rule WOULD flag the classifier, so the allowlist is load-bearing.
  assert.ok(lintSource(text).length > 0, 'expected the classifier text to contain sites');
  const { findings, skipped } = lintTree(root);
  assert.ok(skipped.includes('lib/transport-security.js'), JSON.stringify(skipped));
  assert.equal(findings.filter((f) => f.file === 'lib/transport-security.js').length, 0);
});

test('lintTree skips node_modules, vendor and the test trees', () => {
  const dir = fixtureTree({
    'node_modules/pkg/index.js': 'if (isMicrosoftDevTunnelHost(req.headers.host)) return true;\n',
    'vendor/x.js': 'if (isMicrosoftDevTunnelHost(req.headers.host)) return true;\n',
    'tests-e2e/forged-host.test.js': 'if (isMicrosoftDevTunnelHost(req.headers.host)) return true;\n',
    'lib/a.js': 'const x = 1;\n',
  });
  const { findings, scanned } = lintTree(dir);
  assert.deepEqual(findings, []);
  assert.equal(scanned, 1);
});

test('the CLI fails a tree that still has a shipped gate, and exits 0 on this tree', () => {
  const dirty = fixtureTree({ 'server.js': SHIPPED_SITES.httpLedger });
  const failed = runCli(['--root', dirty]);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stdout, /server\.js:2: /);
  assert.match(failed.stdout, /D-12 forbids them/);

  const report = runCli(['--root', dirty, '--report']);
  assert.equal(report.status, 0, report.stdout);
  assert.match(report.stdout, /tunnel-host-gate-lint: 1 site\(s\) in 1 files/);

  const clean = runCli();
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /^tunnel-host-gate-lint: OK \(\d+ files\)$/m);
});

test('the allowlist names exactly one production path', () => {
  assert.deepEqual([...ALLOWLIST], ['lib/transport-security.js']);
});
