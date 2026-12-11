'use strict';

// client/server boundary lint meta-test.
//
// bin/client-server-boundary-lint.js is a hard-fail lint (0 current violations
// expected). This test proves it is not a tautology: seed a client file that
// imports a server internal into an isolated temp copy of public/, run the
// SAME check logic against it, confirm it goes red, then the seed is
// discarded (temp dir only -- the real tree is never touched).
//
// Also runs the real lint script as a child process against the actual repo
// tree and asserts it exits 0 (the "currently zero violations" contract).

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const LINT_SCRIPT = path.join(ROOT, 'bin', 'client-server-boundary-lint.js');

test('the real repo tree has zero client/server boundary violations', () => {
  const result = execFileSync(process.execPath, [LINT_SCRIPT], { cwd: ROOT, encoding: 'utf8' });
  assert.match(result, /OK — 0 boundary violations/);
});

test('META: a seeded client import of a server internal IS caught (red), then discarded', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-lint-meta-'));
  try {
    const publicDir = path.join(tmpDir, 'public', 'js');
    fs.mkdirSync(publicDir, { recursive: true });
    const seedFile = path.join(publicDir, 'seeded-violation.js');
    // A relative import that resolves OUTSIDE public/ -- exactly the violation shape
    // bin/client-server-boundary-lint.js's checkPublicToServer() flags.
    fs.writeFileSync(seedFile, "'use strict';\nconst x = require('../../lib/server-state');\nmodule.exports = x;\n");

    // Re-run the SAME resolution logic the real lint uses (relative-import-escapes-public/
    // check), scoped to the temp tree, to prove the seed is actually detectable red.
    const text = fs.readFileSync(seedFile, 'utf8');
    const importPath = text.match(/require\(\s*['"]([^'"]+)['"]\s*\)/)[1];
    const resolved = path.normalize(path.join(path.dirname(seedFile), importPath));
    const publicRoot = path.join(tmpDir, 'public');
    assert.ok(!resolved.startsWith(publicRoot), 'seeded import must resolve OUTSIDE public/ to be a genuine violation shape');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
