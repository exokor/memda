'use strict';

// bin/tunnel-host-gate-lint.js
// is the rule — "no Host-gated managed-tunnel check, ever again". This is a unit-tier
// self-test of that lint, so it calls the lint's exported entry points directly (the shape
// tests/render-spec-lint.test.js / tests/answer-owner-lint.test.js use) rather than spawning a
// child: `main([...])` is the exact CLI body the gate runs, so its 0/1 return code and its
// `file:line` output ARE the contract a gate consumer sees. (A `child_process.spawnSync` here
// would be classified integration by tools/classify-test-tier.js and fail
// tools/tier-placement-lint.js — see the report.)
//
// Every fixture is a mkdtemp'd tree under os.tmpdir() (no in-tree writes):
//   (a) a Host read beside a managed-tunnel signal  -> main() returns 1, names lib/x.js:<line>;
//   (b) the same read inside a // comment or a string literal -> returns 0 (masked, not a read);
//   (c) lib/transport-security.js (the ONE allowlisted classifier) -> returns 0;
//   (d) a tests/ subtree -> returns 0 (test trees may forge any Host);
//   (e) the real CTM tree -> returns 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, lintTree } = require('../bin/tunnel-host-gate-lint');

const REAL_ROOT = path.join(__dirname, '..');

// The exact shape that shipped and never fired in production.
const GATED_LINE = 'if (isMicrosoftDevTunnelHost(req.headers.host)) {';

// Run the lint's CLI body over `root`, returning { code, out } — `code` is what the lint sets
// process.exitCode to, `out` is everything it printed (console.log -> process.stdout.write).
function runLint(root) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  try {
    return { code: main(['--root', root]), out: chunks.join('') };
  } finally {
    process.stdout.write = original;
  }
}

function makeTree() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-host-gate-lint-'));
}

function writeFile(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs;
}

test('(a) a Host read beside a managed-tunnel signal fails and names the file:line', () => {
  const root = makeTree();
  try {
    writeFile(root, 'lib/x.js', `'use strict';\n${GATED_LINE}\n`);
    const { code, out } = runLint(root);
    assert.equal(code, 1, `lint must fail:\n${out}`);
    assert.match(out, /lib\/x\.js:2:/, out);
    assert.match(out, /D-12/, out);
    // The structured form a gate consumer could key on.
    const { findings } = lintTree(root);
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line}`), ['lib/x.js:2']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(b) the same read inside a comment or a string literal is not a read', () => {
  const root = makeTree();
  try {
    writeFile(root, 'lib/comment.js', `'use strict';\n// ${GATED_LINE}\nconst ok = 1;\n`);
    writeFile(root, 'lib/string.js', `'use strict';\nconst sample = '${GATED_LINE}';\n`);
    const { code, out } = runLint(root);
    assert.equal(code, 0, `masked reads must pass:\n${out}`);
    assert.match(out, /OK \(2 files\)/, out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(c) the allowlisted classifier (lib/transport-security.js) is skipped', () => {
  const root = makeTree();
  try {
    writeFile(root, 'lib/transport-security.js', `'use strict';\n${GATED_LINE}\n`);
    const { code, out } = runLint(root);
    assert.equal(code, 0, `the allowlist is load-bearing:\n${out}`);
    assert.match(out, /OK \(0 files\)/, out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(d) a tests/ subtree is skipped entirely', () => {
  const root = makeTree();
  try {
    writeFile(root, 'tests/forges-a-tunnel.test.js', `'use strict';\n${GATED_LINE}\n`);
    writeFile(root, 'tests-integration/also-forges.test.js', `'use strict';\n${GATED_LINE}\n`);
    const { code, out } = runLint(root);
    assert.equal(code, 0, `test trees are skipped:\n${out}`);
    assert.match(out, /OK \(0 files\)/, out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(e) the real CTM tree is clean', () => {
  const { code, out } = runLint(REAL_ROOT);
  assert.equal(code, 0, `the shipped tree must be clean:\n${out}`);
  assert.match(out, /tunnel-host-gate-lint: OK \(\d+ files\)/, out);
});
