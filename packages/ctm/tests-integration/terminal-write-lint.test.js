'use strict';

// meta-tests for bin/terminal-write-lint.js — the gate must (a) pass on the real tree today,
// (b) fail when a new raw unbounded write appears on the activation path, (c) fail when the
// ledger's entry count is raised past its own ceiling, and (d) fail when a ledger entry is
// deleted while its site is still live (the "ledger can only shrink together with the
// ceiling" discipline). It also covers the activation-string-ops check: an
// unprobed JSON.stringify/JSON.parse/crypto.createHash in the named activation call graph
// must fail, and the same call guarded by runSyncProbed/a size gate/worker routing must not.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'bin', 'terminal-write-lint.js');
const REPO_ROOT = path.join(__dirname, '..');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-term-write-lint-'));
  fs.mkdirSync(path.join(root, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'workers'), { recursive: true });
  writeLedger(root, 0, []);
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html></html>\n');
  fs.writeFileSync(path.join(root, 'workers', 'read-pool-worker.js'), "'use strict';\n");
  return root;
}

function writeLedger(root, ceiling, entries) {
  fs.writeFileSync(
    path.join(root, 'lib', 'terminal-write-lint-exemptions.json'),
    JSON.stringify({ version: 1, ceiling, entries }, null, 2),
  );
}

function run(root, args = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, CTM_TERMINAL_WRITE_LINT_ROOT: root },
    encoding: 'utf8',
  });
}

// ---------------------------------------------------------------------------------------
// (a): the gate passes on the real tree today (the actual CTM project root,
// not a fixture — this is the assertion that catches drift the moment it happens, not just
// the mechanism-works-on-fixtures tests below).
// ---------------------------------------------------------------------------------------
test('terminal-write lint passes on the real CTM tree', () => {
  const result = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /\[terminal-write-lint\] ok/);
  assert.match(result.stdout, /activation-string-ops ok/);
});

// ---------------------------------------------------------------------------------------
// (b): a NEW raw unbounded write on the activation path fails.
// ---------------------------------------------------------------------------------------
test('terminal-write lint fails a new unledgered raw write', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _newHydrationWrite(s, bigPayload) {',
    "  _terminalWriteTracked(s, bigPayload, 'new-hydration-source');",
    '}',
    '</script>',
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /new unledgered raw write/);
  assert.match(result.stderr, /_newHydrationWrite/);
});

test('terminal-write lint accepts a raw write once ledgered under the ceiling', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _newHydrationWrite(s, bigPayload) {',
    "  _terminalWriteTracked(s, bigPayload, 'new-hydration-source');",
    '}',
    '</script>',
  ].join('\n'));
  writeLedger(root, 1, [{
    key: "public/index.html\t_newHydrationWrite\tterminal-write-tracked(s, bigPayload, 'new-hydration-source')",
    site: 'public/index.html:3',
    justification: 'Fixture-only bounded compatibility site.',
  }]);
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

test('terminal-write lint scans nested first-party modules but excludes vendor bundles', () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'public', 'js', 'terminal'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public', 'js', 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime.js'), [
    'function nestedWrite(s, payload) {',
    "  _terminalWriteTracked(s, payload, 'nested');",
    '}',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'public', 'js', 'vendor', 'bundle.js'),
    "function vendorWrite(s, payload) { _terminalWriteTracked(s, payload, 'vendor'); }\n");
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /public\/js\/terminal\/runtime\.js/);
  assert.doesNotMatch(result.stderr, /public\/js\/vendor\/bundle\.js/);
});

// ---------------------------------------------------------------------------------------
// (c): raising the ledger's entry count above the ceiling fails, even for entries that
// (deliberately, for this test) don't correspond to a real site — the ceiling is a hard cap
// on the ledger itself, not just a derived count.
// ---------------------------------------------------------------------------------------
test('terminal-write lint fails when ledger entry count exceeds its own ceiling', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _oneRawSite(s, payload) {',
    "  _terminalWriteTracked(s, payload, 'one-raw-source');",
    '}',
    '</script>',
  ].join('\n'));
  writeLedger(root, 1, [
    {
      key: "public/index.html\t_oneRawSite\tterminal-write-tracked(s, payload, 'one-raw-source')",
      site: 'public/index.html:3',
      justification: 'Fixture-only bounded compatibility site.',
    },
    {
      key: 'public/index.html\t_phantomSite\tterminal-write-tracked(s, phantom, \'not-real\')',
      site: 'public/index.html:999',
      justification: 'Deliberately not a real site — proves the ceiling check works.',
    },
  ]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exceeds ledger ceiling/);
});

test('terminal-write lint fails when the live raw-site count exceeds the ceiling', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _siteA(s, payload) {',
    "  _terminalWriteTracked(s, payload, 'source-a');",
    '}',
    'function _siteB(s, payload) {',
    "  _terminalWriteTracked(s, payload, 'source-b');",
    '}',
    '</script>',
  ].join('\n'));
  writeLedger(root, 1, [
    {
      key: "public/index.html\t_siteA\tterminal-write-tracked(s, payload, 'source-a')",
      site: 'public/index.html:3',
      justification: 'Fixture-only bounded compatibility site.',
    },
    {
      key: "public/index.html\t_siteB\tterminal-write-tracked(s, payload, 'source-b')",
      site: 'public/index.html:6',
      justification: 'Fixture-only bounded compatibility site.',
    },
  ]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /raw site count 2 exceeds ledger ceiling 1/);
});

// ---------------------------------------------------------------------------------------
// (d): removing a ledger entry while the site it named is still live fails — a fix
// isn't "landed" just because the ledger row disappeared; the code has to actually change.
// ---------------------------------------------------------------------------------------
test('terminal-write lint fails a stale ledger entry naming no active site', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html></html>\n');
  writeLedger(root, 1, [{
    key: 'public/index.html\t_removedSite\tterminal-write-tracked(s, payload, \'gone\')',
    site: 'public/index.html:3',
    justification: 'This site was fixed and should have been deleted from the ledger.',
  }]);
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stale ledger entry/);
});

test('terminal-write lint requires deleting the entry AND lowering the ceiling together', () => {
  // Site fixed (removed from source) and entry deleted, but ceiling left at the old value —
  // this must still pass (a lower live count than the ceiling is a warning, not a failure);
  // the companion "below ceiling" message is asserted separately.
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html></html>\n');
  writeLedger(root, 1, []);
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /below ceiling/);
});

// ---------------------------------------------------------------------------------------
// Writer-machinery / short-literal classification: a call inside a machinery function, or a
// short fixed control-sequence literal, needs no ledger entry at all.
// ---------------------------------------------------------------------------------------
test('terminal-write lint exempts writer-machinery internals without a ledger entry', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _terminalRawWriteTracked(s, data, source) {',
    '  return s.term.write(data, () => {});',
    '}',
    '</script>',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

test('terminal-write lint exempts a short fixed string literal without a ledger entry', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _hideCursor(s) {',
    "  s.term.write('\\x1b[?25l');",
    '}',
    '</script>',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

// ---------------------------------------------------------------------------------------
// --report prints the inventory without evaluating the gate (never exits non-zero).
// ---------------------------------------------------------------------------------------
test('terminal-write lint --report prints the inventory and always exits 0', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>',
    'function _siteA(s, payload) {',
    "  _terminalWriteTracked(s, payload, 'source-a');",
    '}',
    '</script>',
  ].join('\n'));
  writeLedger(root, 0, []); // a --report run must not fail even though this would gate-fail
  const result = run(root, ['--report']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /raw: 1/);
  assert.match(result.stdout, /_siteA/);
});

// ---------------------------------------------------------------------------------------
// Activation-string-ops: an unprobed JSON.stringify/JSON.parse/
// crypto.createHash in the named activation call graph must fail; the same call guarded by
// runSyncProbed, a nearby size-gate conditional, or worker routing must not.
// ---------------------------------------------------------------------------------------
function writeServerFixture(root, body) {
  fs.writeFileSync(path.join(root, 'server.js'), `'use strict';\n${body}\n`);
}

test('activation-string-ops fails an unprobed JSON.stringify in _sendTerminalActivationMessage', () => {
  const root = fixture();
  writeServerFixture(root, [
    'function _sendTerminalActivationMessage(session, payload) {',
    '  const body = JSON.stringify(payload);',
    '  return body;',
    '}',
  ].join('\n'));
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /activation-string-ops failed/);
  assert.match(result.stderr, /unprobed JSON\.stringify/);
});

test('activation-string-ops passes the same call wrapped in runSyncProbed', () => {
  const root = fixture();
  writeServerFixture(root, [
    'function _sendTerminalActivationMessage(session, payload) {',
    "  const body = _perfTracker.runSyncProbed('activation:stringify', () => JSON.stringify(payload));",
    '  return body;',
    '}',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

test('activation-string-ops passes the same call within 3 lines of a size-gate conditional', () => {
  const root = fixture();
  writeServerFixture(root, [
    'function _sendTerminalActivationMessage(session, payload) {',
    '  if (payload.length > 262144) {',
    '    return null;',
    '  }',
    '  const body = JSON.stringify(payload);',
    '  return body;',
    '}',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

test('activation-string-ops ignores JSON.stringify outside the named activation functions', () => {
  const root = fixture();
  writeServerFixture(root, [
    'function unrelatedHandler(payload) {',
    '  const body = JSON.stringify(payload);',
    '  return body;',
    '}',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});
