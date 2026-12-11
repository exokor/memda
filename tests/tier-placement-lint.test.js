'use strict';

// tools/tier-placement-lint.js now scans tests-slow/ too (for the
// git-spawn-requires-sanitized-env rule), and a file placed there must never be
// reported as a "misplaced unit-tier" violation -- scanViolations only ever walks
// a project's unit-tier root (tests/), so a tests-slow/ file is simply outside its
// scope, never flagged.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanViolations, scanGitSpawnViolations } = require('../tools/tier-placement-lint');
const { classifyFile } = require('../tools/classify-test-tier');

function makeFixtureProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-placement-fixture-'));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests-slow'), { recursive: true });
  return root;
}

test('scanViolations never flags a tests-slow/ file (out of the unit-tier root scope)', () => {
  const root = makeFixtureProject();
  try {
    // A file under tests-slow/ that WOULD classify as e2e/integration if it were
    // scanned (spawns a server entrypoint) -- but scanViolations only walks
    // <projectRoot>/tests, so tests-slow/ is never visited.
    fs.writeFileSync(
      path.join(root, 'tests-slow', 'soak.test.js'),
      "const { spawn } = require('child_process');\nspawn('server.js');\n",
    );
    fs.writeFileSync(path.join(root, 'tests', 'plain.test.js'), "require('node:test');\n");
    const violations = scanViolations(path.join(root, 'tests'), root);
    assert.deepEqual(violations, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanGitSpawnViolations now scans tests-slow/ for the git-spawn-requires-sanitized-env rule', () => {
  const root = makeFixtureProject();
  try {
    fs.writeFileSync(
      path.join(root, 'tests-slow', 'unsafe-git.test.js'),
      "const { spawnSync } = require('child_process');\nspawnSync('git', ['status']);\n",
    );
    const violations = scanGitSpawnViolations(root);
    assert.ok(
      violations.some((v) => v.file === 'tests-slow/unsafe-git.test.js'),
      `expected a violation for the tests-slow/ file; got: ${JSON.stringify(violations)}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a mkdtemp fixture rooted in os.tmpdir() is unit-safe; one aimed elsewhere still classifies as integration', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-lint-mkdtemp-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'tmp-rooted.test.js'), [
      "const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');",
      "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-fixture-'));",
      "require('node:test')('uses a tmpdir fixture', () => { fs.rmSync(dir, { recursive: true, force: true }); });",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'tests', 'elsewhere.test.js'), [
      "const fs = require('node:fs');",
      "const dir = fs.mkdtempSync('/var/folders/fixture-');",
      "require('node:test')('uses a non-tmpdir fixture', () => { fs.rmSync(dir, { recursive: true, force: true }); });",
      '',
    ].join('\n'));
    const violations = scanViolations(path.join(root, 'tests'), root);
    const files = violations.map((v) => path.basename(v.file || v.relPath || v.path || String(v)));
    assert.equal(files.includes('tmp-rooted.test.js'), false, JSON.stringify(violations));
    assert.equal(files.includes('elsewhere.test.js'), true, JSON.stringify(violations));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a lifetime member fork helper does not count as spawning a server process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-member-fork-'));
  try {
    const file = path.join(root, 'captured-context.test.js');
    fs.writeFileSync(file, [
      "const lifetime = { fork(parent) { return parent; } };",
      "const source = fs.readFileSync('server.js', 'utf8');",
      'lifetime.fork(parent);',
      '',
    ].join('\n'));
    assert.equal(classifyFile(file, 'tests/captured-context.test.js').tier, 'unit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('child_process fork forms retain e2e and conservative integration classification', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-real-fork-'));
  try {
    const direct = path.join(root, 'direct.test.js');
    const destructured = path.join(root, 'destructured.test.js');
    const imported = path.join(root, 'imported.test.js');
    const dollarNamespace = path.join(root, 'dollar-namespace.test.js');
    const dollarAlias = path.join(root, 'dollar-alias.test.js');
    const aliasChain = path.join(root, 'alias-chain.test.js');
    const receiverDestructure = path.join(root, 'receiver-destructure.test.js');
    const aliasDestructure = path.join(root, 'alias-destructure.test.js');
    const helperDestructure = path.join(root, 'helper-destructure.test.js');
    const unrelated = path.join(root, 'unrelated.test.js');
    fs.writeFileSync(direct, "require('node:child_process').fork('server.js');\n");
    fs.writeFileSync(destructured, "const { fork } = require('child_process'); fork('server.js');\n");
    fs.writeFileSync(imported, "import { fork as launchChild } from 'node:child_process'; launchChild('server.js');\n");
    fs.writeFileSync(dollarNamespace, "import * as $childProcess from 'node:child_process'; $childProcess.fork('server.js');\n");
    fs.writeFileSync(dollarAlias, "import { fork as launch$Child } from 'node:child_process'; launch$Child('server.js');\n");
    fs.writeFileSync(aliasChain, "const cp = require('node:child_process'); const launcher = cp; launcher.fork('server.js');\n");
    fs.writeFileSync(receiverDestructure, "const cp = require('node:child_process'); const { fork } = cp; fork('server.js');\n");
    fs.writeFileSync(aliasDestructure, "const $cp = require('node:child_process'); const cpAlias = $cp; const { fork: launch$Child } = cpAlias; launch$Child('server.js');\n");
    fs.writeFileSync(helperDestructure, "const helper = { fork(target) { return target; } }; const { fork } = helper; fork('server.js');\n");
    fs.writeFileSync(unrelated, "const { fork } = helpers; fork(parent); require('node:child_process');\n");
    assert.equal(classifyFile(direct, 'tests/direct.test.js').tier, 'e2e');
    assert.equal(classifyFile(destructured, 'tests/destructured.test.js').tier, 'e2e');
    assert.equal(classifyFile(imported, 'tests/imported.test.js').tier, 'e2e');
    assert.equal(classifyFile(dollarNamespace, 'tests/dollar-namespace.test.js').tier, 'e2e');
    assert.equal(classifyFile(dollarAlias, 'tests/dollar-alias.test.js').tier, 'e2e');
    assert.equal(classifyFile(aliasChain, 'tests/alias-chain.test.js').tier, 'e2e');
    assert.deepEqual([
      classifyFile(receiverDestructure, 'tests/receiver-destructure.test.js').tier,
      classifyFile(aliasDestructure, 'tests/alias-destructure.test.js').tier,
      classifyFile(helperDestructure, 'tests/helper-destructure.test.js').tier,
    ], ['e2e', 'e2e', 'unit']);
    assert.equal(classifyFile(unrelated, 'tests/unrelated.test.js').tier, 'integration');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
